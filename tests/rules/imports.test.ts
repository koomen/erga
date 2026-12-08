// The shape of the code, as rules its imports keep (this header). The layers, lowest first: a file
// imports only its own layer and the layers below it.
//
//   1. shared/        nothing of ours (shared/logo/ is data: any layer may import it).
//                     shared/browser/ holds browser helpers shared between client/, page-runtime/ and templates/shared/*/ui/
//                     (imports only shared/, contracts/page/, contracts/room/, and browser document/model/; never imported
//                     by non-browser code).
//                     gate/ too (the auth gate: its core and its mounts): it imports nothing of ours, and runs apart
//                     from Erga where the deploy puts it in front. gate/build.ts is a tool.
//   1.5 contracts/    cross-runtime boundaries (page/, room/, tools/, http/, bridge/). Imports only shared/
//                     (non-browser), contracts/ and packages. contracts/page/, contracts/room/, and
//                     contracts/http/agent-log.ts are plain TS (never value-import Effect) so browsers can use them.
//                     Browser code may import Effect-using contracts (tools/, http/, bridge/) with `import type` only.
//   2. document/      shared/ and contracts/. It gets the directory and the sandbox through DocumentDeps. It knows no
//                     agent. One documented exception: document/api/operations.ts imports templates/shared/text/api/edits.ts
//                     directly (benchmarking Worker Loader sandboxing showed a 129 KB duplicated bundle, a Change[] vs
//                     PageOp[] seam mismatch, and 1,010 ms cold Bun fallback). Its files are in six folders, highest
//                     first: a file imports only its own folder and those below.
//                       api/      serves the document to callers
//                       room/     runs the open document
//                       history/  cuts versions and brings them back
//                       life/     opens, closes and expires the document
//                       store/    saves and loads bytes
//                       model/    defines what a document is: no IO of its own, and all that the browser has
//   3. server/'s areas (directory, identity, documents, pages, sites, admin, operations) and its other files but app.ts and
//                     api.ts: platform.ts, http.ts, security.ts, live.ts, health.ts. directory/ never
//                     imports identity/; documents/ and admin/ never import operations/.
//   4. agents/        each person's agent and the tools
//   5. server/app.ts and server/api.ts: the route table, and the HTTP API for outside agents
//   6. worker/        the app Worker. It knows no instance's name: the deploy and the request tell it.
//   7. Browser zones — three disjoint areas, none importing another:
//        client/        Erga's shell UI around a document (never imports page-runtime/ or templates/shared/).
//        page-runtime/  Erga's code inside a document frame: room sync, reader, page tools, inline scripts (never
//                       imports client/; never statically imports templates/shared/ — only page-runtime/room/frame.ts lazily
//                       dynamic-imports templates/shared/text/ui/text.ts).
//        templates/shared/{text,steps}/
//                       in-document libraries (text editor and steps: templates/shared/<name>/api/ needs no browser and never
//                       imports ui/ or shared/browser/; templates/shared/<name>/ui/ never imports page-runtime/ or client/).
//                     All three may import shared/ (including shared/browser/ for browser UI), browser contracts
//                     (contracts/page/, contracts/room/, contracts/http/agent-log.ts), Effect contracts with `import type`
//                     only (client/ and page-runtime/), and of document/ only model/ (content.ts, pages.ts, merge.ts;
//                     names.ts's types).
//                     (tests/rules/browser-imports.test.ts follows what the bundles reach)
//   8. deploy/, dev/, tests/, client/build.ts (with build-shared.ts) and the scripts at the top: anything. Nothing imports them.
//      But deploy/deployer/ and deploy/hosts/*/deployer/ (the code that deploys with a credential in someone's cloud account)
//      import only deployer modules and Effect, and deploy/hosts/aws/ and deploy/hosts/cloudflare/ never import each other.
//
// And:
//   - An area of server/ is imported from outside only through its index.ts. Tools may look inside.
//   - Only worker/ imports cloudflare:workers: the Worker's bindings and types stay there.
//   - `bun erga` reaches no file of .build/ (git ignores it): it runs in a new clone, after only `bun install`.
//   - A layer adds its part of server/platform.ts's Platform with a `declare module`, not an import the other way.
//
// Type-only imports count too: a type from the wrong place is a dependency on it.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, test } from "bun:test";

const ROOT = resolve(import.meta.dir, "../..");
/** The repository's 14 flat root folders: a new top-level folder is a deliberate layout decision. */
const ROOT_PARTS = [
  "agents",
  "bridge",
  "client",
  "contracts",
  "deploy",
  "dev",
  "document",
  "gate",
  "page-runtime",
  "server",
  "shared",
  "templates",
  "tests",
  "worker",
];
const AREAS = ["directory", "identity", "documents", "pages", "sites", "admin", "operations", "news"];
/** The repository's folders (an import that names none is a package's). */
const REPO = readdirSync(ROOT).filter((n) => !n.startsWith(".") && n != "node_modules" && statSync(join(ROOT, n)).isDirectory());
const BROWSER_DOCUMENT = ["document/model/content", "document/model/pages", "document/model/merge"];
/** The folders of document/, highest first. */
const DOCUMENT = ["api", "room", "history", "life", "store", "model"];
const folderOf = (path: string) => (path.startsWith("document/") ? DOCUMENT.indexOf(path.split("/")[1]) : null);

/** Every .ts file under these folders, as repo paths. */
function files(dirs: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (name != "node_modules") walk(p);
      } else if (name.endsWith(".ts")) out.push(relative(ROOT, p));
    }
  };
  for (const d of dirs) walk(join(ROOT, d));
  return out;
}

/** A file's imports (static and dynamic), relative ones as repo paths without the extension, whether type-only, and whether dynamic. */
function imports(file: string): { spec: string; type: boolean; dynamic: boolean }[] {
  const src = readFileSync(join(ROOT, file), "utf8");
  const out: { spec: string; type: boolean; dynamic: boolean }[] = [];
  for (const m of src.matchAll(/(?:^\s*(?:import|export)\s+(type\s+)?[^;]*?from\s+|(import\s*\(\s*))["']([^"']+)["']/gm)) {
    const spec = m[3];
    const path = spec.startsWith(".")
      ? relative(ROOT, resolve(join(ROOT, file), "..", spec))
          .replace(/\.ts$/, "")
          .replace(/\/index$/, "/index")
      : spec;
    out.push({ spec: path, type: !!m[1], dynamic: !!m[2] });
  }
  return out;
}

const BROWSER_CONTRACTS = ["contracts/page/", "contracts/room/", "contracts/http/agent-log"];
const isBrowserContract = (path: string) => BROWSER_CONTRACTS.some((p) => (p.endsWith("/") ? path.startsWith(p) : path == p));
const isEffect = (spec: string) => spec == "effect" || spec.startsWith("effect/") || spec.startsWith("@effect/");
/**
 * Prototype branch (`effect-client-prototype`) narrow relaxation: only the 6 converted shell live-connection files may
 * value-import Effect. Every other browser file and browser contract remains forbidden from value-importing Effect.
 */
const PROTOTYPE_EFFECT_BROWSER = new Set([
  "contracts/page/messages",
  "client/live/socket",
  "client/shell/shell-room",
  "client/shell/page-frame",
  "client/shell/page-tools",
  "client/agent/stream",
]);
const isBrowserShared = (path: string) => path.startsWith("shared/browser/");
const isLib = (path: string) => /^templates\/shared\/(text|steps)\//.test(path);
const isLibApi = (path: string) => isLib(path) && path.split("/")[3] == "api";
const isLibUi = (path: string) => isLib(path) && path.split("/")[3] != "api";
const isHostDeployer = (path: string) =>
  path.startsWith("deploy/hosts/cloudflare/deployer/") || path.startsWith("deploy/hosts/aws/deployer/");

/** A file's layer (1-7, as above), or 8 for the tools. */
function layer(path: string): number {
  const top = path.split("/")[0];
  if (top == "shared") return isBrowserShared(path) ? 7 : 1;
  if (top == "contracts") return 1.5;
  if (top == "gate") return path == "gate/build" ? 8 : 1;
  if (top == "templates") return 7;
  if (top == "page-runtime") return 7;
  if (top == "document") return 2;
  if (top == "server") return path == "server/app" || path == "server/api" ? 5 : 3;
  if (top == "agents") return 4;
  if (top == "worker") return 6;
  if (top == "client") return path == "client/build" || path == "client/build-shared" ? 8 : 7;
  return 8;
}

/** What is wrong with `from` importing `to` (repo paths without .ts), or null. */
function wrong(from: string, to: string, type: boolean, dynamic = false): string | null {
  if (from.startsWith("deploy/hosts/aws/") && to.startsWith("deploy/hosts/cloudflare/"))
    return "deploy/hosts/aws/ never imports deploy/hosts/cloudflare/";
  if (from.startsWith("deploy/hosts/cloudflare/") && to.startsWith("deploy/hosts/aws/"))
    return "deploy/hosts/cloudflare/ never imports deploy/hosts/aws/";
  if (from.startsWith("deploy/deployer/")) {
    const orchestrator = from == "deploy/deployer/deploy" || from == "deploy/deployer/rollback";
    return to.startsWith("deploy/deployer/") || (orchestrator && isHostDeployer(to)) || to == "effect" || to.startsWith("effect/")
      ? null
      : "deploy/deployer/ imports only its own files (deploy/rollback also host deployers) and Effect";
  }
  if (from.startsWith("deploy/hosts/cloudflare/deployer/"))
    return to.startsWith("deploy/hosts/cloudflare/deployer/") ||
      to.startsWith("deploy/deployer/") ||
      to == "effect" ||
      to.startsWith("effect/")
      ? null
      : "deploy/hosts/cloudflare/deployer/ imports only its own files, deploy/deployer/, and Effect";
  if (from.startsWith("deploy/hosts/aws/deployer/"))
    return to.startsWith("deploy/hosts/aws/deployer/") || to.startsWith("deploy/deployer/") || to == "effect" || to.startsWith("effect/")
      ? null
      : "deploy/hosts/aws/deployer/ imports only its own files, deploy/deployer/, and Effect";
  if (to.startsWith("cloudflare:")) return from.startsWith("worker/") ? null : "only worker/ imports cloudflare:workers";
  const mine = layer(from);
  // Effect stays on the server: browser code and browser-imported contracts may use `import type` only,
  // except the 6 converted shell connection-layer files on the `effect-client-prototype` branch.
  if (!type && isEffect(to) && (mine == 7 || isBrowserContract(from)) && !PROTOTYPE_EFFECT_BROWSER.has(from))
    return "browser code and browser contracts may import Effect with `import type` only";
  if (!REPO.includes(to.split("/")[0])) return null;
  const theirs = layer(to);
  if (mine == 8) return null;
  // One documented exception: document/api/operations.ts invokes erga/text's pure edits directly (see header).
  if (from == "document/api/operations" && to == "templates/shared/text/api/edits") return null;
  if (from.startsWith("contracts/")) {
    if ((to.startsWith("shared/") && !isBrowserShared(to)) || to.startsWith("contracts/")) return null;
    return "contracts/ imports only non-browser shared/, contracts/ and packages";
  }
  if (mine == 7) {
    // Browser-shared helpers: shared/, browser contracts, and browser document/model/ only.
    if (isBrowserShared(from)) {
      if (to.startsWith("shared/") || isBrowserContract(to) || BROWSER_DOCUMENT.includes(to)) return null;
      return "shared/browser/ imports only shared/, browser contracts, and browser document/model/";
    }
    // Library pure APIs (templates/shared/<name>/api/): no DOM, no UI, no shared/browser/, no page-runtime/, no client/.
    if (isLibApi(from)) {
      const lib = from.split("/")[2];
      if ((to.startsWith("shared/") && !isBrowserShared(to)) || isBrowserContract(to) || to.startsWith(`templates/shared/${lib}/api/`))
        return null;
      return "templates/shared/<name>/api/ imports only non-browser shared/, browser contracts, and its own api/";
    }
    // Library UIs (templates/shared/<name>/ui/): never import page-runtime/ or client/.
    if (isLibUi(from)) {
      const lib = from.split("/")[2];
      if (to.startsWith(`templates/shared/${lib}/`) || to.startsWith("shared/") || isBrowserContract(to) || BROWSER_DOCUMENT.includes(to))
        return null;
      return "templates/shared/<name>/ui/ imports only its own library, shared/, browser contracts, and browser document/model/ (never page-runtime/ or client/)";
    }
    // page-runtime/: disjoint from client/ and from templates/shared/ (only frame.ts lazily dynamic-imports templates/shared/text/ui/text).
    if (from.startsWith("page-runtime/")) {
      if (from == "page-runtime/room/frame" && to == "templates/shared/text/ui/text" && dynamic) return null;
      if (
        to.startsWith("page-runtime/") ||
        to.startsWith("shared/") ||
        isBrowserContract(to) ||
        (type && to.startsWith("contracts/")) ||
        BROWSER_DOCUMENT.includes(to)
      )
        return null;
      return "page-runtime/ imports only page-runtime/, shared/, browser contracts (or `import type` from Effect contracts), and browser document/model/ (never client/ or static templates/shared/)";
    }
    // client/ (shell): disjoint from page-runtime/ and templates/shared/.
    if (
      to.startsWith("client/") ||
      to.startsWith("shared/") ||
      isBrowserContract(to) ||
      (type && to.startsWith("contracts/")) ||
      BROWSER_DOCUMENT.includes(to) ||
      (type && to.startsWith("document/model/"))
    )
      return null;
    return "client/ imports only client/, shared/, browser contracts (or `import type` from Effect contracts), and browser document/ files (never page-runtime/ or templates/shared/)";
  }
  if (theirs == 8) {
    return "nothing above the tools imports them";
  }
  if (theirs == 7) return "only the browser imports client/, page-runtime/, shared/browser/, and templates/";
  if (theirs > mine) return `layer ${mine} imports layer ${theirs}`;
  const mineIn = folderOf(from),
    theirsIn = folderOf(to);
  if (mineIn == -1) return "a file of document/ is in one of its six folders";
  if (mineIn != null && theirsIn != null && theirsIn < mineIn)
    return `document/${DOCUMENT[mineIn]}/ imports document/${DOCUMENT[theirsIn]}/, which is above it`;
  // The document knows no agent: nothing of agents/ (the layers), and no route or file of its own by that name.
  if (mineIn != null && /agent/.test(to)) return "document/ names no agent";
  const area = /^server\/([a-z-]+)\/(.+)$/.exec(to);
  if (area && AREAS.includes(area[1]) && area[2] != "index" && !from.startsWith(`server/${area[1]}/`))
    return `server/${area[1]} is imported through its index.ts`;
  if (from.startsWith("server/directory/") && to.startsWith("server/identity/")) return "directory/ never imports identity/";
  if ((from.startsWith("server/documents/") || from.startsWith("server/admin/")) && to.startsWith("server/operations/"))
    return "documents/ and admin/ never import operations/ (operations/ imports documents/, which imports admin/)";
  return null;
}

test("the repository root has only its 14 documented folders", () => {
  expect([...REPO].sort()).toEqual([...ROOT_PARTS].sort());
});

test("every import keeps the layers", () => {
  const found: string[] = [];
  const code = [
    "shared",
    "contracts",
    "gate",
    "templates",
    "page-runtime",
    "document",
    "server",
    "agents",
    "worker",
    "client",
    "deploy",
    "dev",
    "bridge",
  ];
  for (const f of files(code)) {
    const from = f.replace(/\.ts$/, "");
    for (const { spec, type, dynamic } of imports(f)) {
      const why = wrong(from, spec, type, dynamic);
      if (why) found.push(`${f} imports ${spec}: ${why}`);
    }
  }
  expect(found).toEqual([]);
});

test("bun erga reaches no file of the build: it runs in a new clone", () => {
  const seen = new Set<string>();
  const todo = ["deploy/cli/main"];
  const built: string[] = [];
  for (let from = todo.pop(); from; from = todo.pop()) {
    const file = [`${from}.ts`, `${from}/index.ts`].find((f) => !seen.has(f) && existsSync(join(ROOT, f)));
    if (!file) continue;
    seen.add(file);
    for (const { spec, type } of imports(file)) {
      if (spec.startsWith(".build/")) built.push(`${file} imports ${spec}`);
      else if (!type && REPO.includes(spec.split("/")[0])) todo.push(spec);
    }
  }
  expect(built).toEqual([]);
});

test("the rules catch what they are for", () => {
  const no = [
    ["shared/html", "document/model/pages"],
    ["shared/html", "shared/browser/look"],
    ["document/life/document", "agents/models"],
    ["document/life/document", "document/room/open"],
    ["document/history/history", "document/api/uploads"],
    ["document/store/storage", "document/room/room"],
    ["document/model/access", "document/store/storage"],
    ["document/model/pages", "shared/browser/link-target"],
    ["document/room/open", "document/api/http"],
    ["document/tabs", "document/room/room"],
    ["client/shell/main", "document/room/room"],
    ["client/shell/main", "document/api/http"],
    ["client/shell/main", "page-runtime/room/frame"],
    ["client/shell/main", "templates/shared/text/ui/editor"],
    ["page-runtime/room/core", "client/shell/main"],
    ["page-runtime/room/frame", "templates/shared/text/ui/editor"],
    ["page-runtime/room/frame", "templates/shared/text/ui/text"],
    ["templates/shared/text/ui/input", "page-runtime/room/core"],
    ["templates/shared/text/ui/caret", "page-runtime/room/moves"],
    ["templates/shared/text/ui/controls", "client/shell/main"],
    ["shared/browser/look", "client/shell/main"],
    ["shared/browser/look", "page-runtime/room/core"],
    ["shared/browser/look", "templates/shared/text/ui/controls"],
    ["server/directory/settings", "server/identity/index"],
    ["server/documents/view", "server/directory/users"],
    ["server/admin/routes", "server/operations/index"],
    ["server/platform", "agents/admin/sessions"],
    ["server/platform", "worker/env"],
    ["agents/tools", "server/api"],
    ["server/identity/settings", "deploy/cli/config"],
    ["worker/platform", "deploy/cli/config"],
    ["worker/blobs", "deploy/cli/config"],
    ["client/shell/main", "deploy/cli/config"],
    ["worker/objects/document", "dev/disk-storage"],
    ["server/health", "deploy/hosts/cloudflare/pipeline"],
    ["deploy/deployer/deploy", "deploy/hosts/cloudflare/pipeline"],
    ["deploy/deployer/github", "deploy/hosts/cloudflare/deployer/cloudflare-api"],
    ["deploy/hosts/cloudflare/deployer/cloudflare", "shared/bytes"],
    ["deploy/hosts/cloudflare/deployer/cloudflare", "deploy/hosts/aws/deployer/aws"],
    ["deploy/hosts/cloudflare/pipeline", "deploy/hosts/aws/setup"],
    ["deploy/hosts/aws/deployer/aws", "deploy/hosts/aws/machine"],
    ["deploy/hosts/aws/deployer/celld", "deploy/hosts/cloudflare/deployer/cloudflare"],
    ["deploy/hosts/aws/setup", "deploy/hosts/cloudflare/deployer/cloudflare-api"],
    ["deploy/deployer/deploy", "node:fs"],
    ["deploy/deployer/deploy", "bun"],
    ["server/app", "cloudflare:workers"],
    ["client/shell/main", "document/api/host"],
    ["templates/shared/text/api/rules", "templates/shared/text/ui/editor"],
    ["templates/shared/text/api/rules", "shared/browser/link-target"],
    ["templates/shared/text/ui/editor", "document/api/host"],
    ["document/api/operations", "templates/shared/text/ui/editor"],
    ["document/api/host", "templates/shared/text/api/rules"],
    ["shared/html", "contracts/page/ops"],
    ["contracts/page/ops", "server/app"],
    ["contracts/page/ops", "document/model/pages"],
    ["contracts/page/ops", "client/shell/main"],
    ["contracts/page/ops", "shared/browser/look"],
    ["contracts/tools/documents", "server/directory/index"],
    ["contracts/http/agent", "agents/person/routes"],
    ["contracts/http/document", "document/api/http"],
  ];
  for (const [from, to] of no) expect([from, to, wrong(from, to, true, false)]).not.toEqual([from, to, null]);
  // Value imports that must be `import type` (or forbidden) for browser code and browser contracts:
  const noValue = [
    ["contracts/page/ops", "effect/Schema"],
    ["contracts/room/socket", "effect/Effect"],
    ["contracts/http/agent-log", "effect/Schema"],
    ["client/shell/main", "effect/Schema"],
    ["client/shell/main", "contracts/bridge/protocol"],
    ["client/common/tools", "contracts/tools/index"],
    ["client/agent/person-agent", "contracts/http/agent"],
    ["client/shell/main", "contracts/http/document"],
    ["page-runtime/room/frame", "contracts/bridge/protocol"],
    ["page-runtime/room/frame", "contracts/http/document"],
    ["page-runtime/room/frame", "effect/Schema"],
    ["shared/browser/look", "effect/Schema"],
  ];
  for (const [from, to] of noValue) expect([from, to, wrong(from, to, false, false)]).not.toEqual([from, to, null]);
  const yes: readonly [string, string, boolean, boolean?][] = [
    ["client/shell/main", "contracts/http/document", true],
    ["client/common/tools", "contracts/tools/index", true],
    ["client/agent/person-agent", "contracts/http/agent", true],
    ["client/agent/person-agent", "contracts/http/agent-log", false],
    ["client/shell/main", "document/model/names", true],
    ["client/shell/main", "document/model/pages", false],
    ["client/shell/main", "shared/browser/alerts", false],
    ["client/shell/main", "contracts/page/messages", false],
    ["client/shell/main", "contracts/room/socket", false],
    ["client/shell/main", "contracts/bridge/protocol", true],
    ["client/shell/main", "effect/Schema", true],
    ["page-runtime/room/frame", "templates/shared/text/ui/text", false, true],
    ["page-runtime/room/collab", "contracts/http/document", true],
    ["page-runtime/room/core", "contracts/page/editor", true],
    ["page-runtime/room/core", "shared/browser/look", false],
    ["templates/shared/text/ui/edit", "templates/shared/text/api/rules", false],
    ["templates/shared/text/ui/edit", "contracts/page/editor", true],
    ["templates/shared/text/ui/controls", "shared/browser/look", false],
    ["shared/browser/uploads", "contracts/room/socket", true],
    ["shared/browser/link-target", "document/model/pages", false],
    ["document/api/operations", "templates/shared/text/api/edits", false],
    ["contracts/bridge/protocol", "effect/Schema", false],
    ["contracts/bridge/protocol", "contracts/http/agent-log", true],
    ["contracts/tools/documents", "effect/Schema", false],
    ["contracts/http/agent", "contracts/http/routes", false],
    ["document/api/host", "document/life/document", false],
    ["document/room/open", "document/history/history", true],
    ["worker/platform", "server/health", true],
    ["tests/unit/document/room.test", "worker/objects/document", false],
    ["deploy/deployer/deploy", "deploy/deployer/job", false],
    ["deploy/deployer/deploy", "deploy/hosts/cloudflare/deployer/cloudflare", false],
    ["deploy/deployer/deploy", "deploy/hosts/aws/deployer/aws", false],
    ["deploy/hosts/cloudflare/deployer/cloudflare", "deploy/deployer/http", false],
    ["deploy/hosts/cloudflare/deployer/cloudflare", "effect/Schedule", false],
    ["deploy/hosts/aws/deployer/aws", "deploy/deployer/http", false],
    ["deploy/hosts/cloudflare/pipeline", "deploy/hosts/cloudflare/deployer/cloudflare", false],
  ];
  for (const [from, to, type, dynamic] of yes) expect([from, to, wrong(from, to, type, dynamic ?? false)]).toEqual([from, to, null]);
});

test("the document's own routes name no agent: a caller is a user, in person or via something", () => {
  const routes = ["contracts/http/document.ts", "document/api/http.ts"].flatMap((f) =>
    [...readFileSync(join(ROOT, f), "utf8").matchAll(/"\/api\/[^"]*"/g)].map((m) => m[0])
  );
  expect(routes.length).toBeGreaterThan(5);
  expect(routes.filter((r) => /agent/.test(r))).toEqual([]);
});
