// The deploy pipeline on a new instance (as `bun erga setup` deploys one; tests/unit/deploy/deploy-targets.test.ts has an instance
// that runs already, and a second one: the same pipeline), against the pretend
// Cloudflare, with the release this checkout builds (tests/helpers/release.ts): every step, what
// it asks Cloudflare for, a second deploy, what it refuses, its errors, and the pieces around it (the assets' hash,
// the shared pages host).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "bun:test";
import { assetHash, HEADERS_FILE } from "../../../deploy/hosts/cloudflare/deployer/cloudflare";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api";
import { DeployError } from "../../../deploy/deployer/http";
import { runPipeline, STEPS, type Target } from "../../../deploy/hosts/cloudflare/pipeline";
import type { Release } from "../../../deploy/deployer/release-format";
import { mockCloudflare } from "../../mocks/mock-cloudflare";
import { HEADERS } from "../../../client/build.ts";
import type { AssetManifest } from "../../../shared/assets.ts";
import { pagesHost, pagesOrigin } from "../../../server/documents/index.ts";
import { fakePlatform } from "../../helpers/platform";
import { quietConsole } from "../../helpers/quiet.ts";
import { readRelease } from "../../helpers/release.ts";
import { templateFiles, templateGuides, writeInline } from "../../../client/build.ts";
import { TEMPLATE_FILES, TEMPLATES as BUILT } from "../../../server/pages/templates.ts";

quietConsole();

const ACC = "0123456789abcdef0123456789abcdef";
let release: Release;

beforeAll(async () => {
  release = await readRelease();
}, 120_000);

/** A new server in the account: on workers.dev, its pages on a separate pages zone, Ada its admin, its own new secret. */
const plan = (over: Partial<Target> = {}): Target => ({
  label: ACC,
  accountId: ACC,
  workerName: "erga",
  databaseName: "erga",
  subdomain: "ada-mock",
  app: { kind: "workers.dev" },
  pages: { kind: "zone", zoneId: "zone0000000000000000000000000002", zoneName: "ada-pages.net" },
  vars: { GITHUB_CLIENT_ID: "" },
  secrets: { SESSION_SECRET: "a-secret-for-the-new-server-0123456789" },
  ...over,
});

async function run(token: string, t: Target, mock = mockCloudflare()) {
  const steps: string[] = [];
  const result = await runPipeline(new Cloudflare(token, mock.fetch), release, t, {
    sleep: async () => {},
    waitMs: 1000,
    report: (id, status, detail) => steps.push(`${id}:${status}${detail ? ` ${detail}` : ""}`),
  });
  return { result, steps, state: mock.state, mock };
}

describe("deploying", () => {
  test("the release is this checkout's build, the same for every instance", () => {
    expect(release.worker.name).toBe("erga");
    expect(release.modules[release.mainModule]).toBeDefined();
    // The client's build (client/build.ts): its files by their hashes, the list of them, and their headers.
    expect(Object.keys(release.assets)).toContain("/manifest.json");
    expect(Object.keys(release.assets)).toContain(HEADERS_FILE);
    const built = JSON.parse(new TextDecoder().decode(release.assets["/manifest.json"])) as AssetManifest;
    for (const name of ["page.js", "frame.js", "editor.html", "style.css"])
      expect(Object.keys(release.assets)).toContain(built.files[name]);
    expect(Object.keys(release.assets).some((p) => p.startsWith("/release"))).toBe(false);
    expect(Object.keys(release.assets)).not.toContain("/inline-code.ts");
    expect(Object.keys(release.migrations)[0]).toBe("0001_erga.sql");
    // GitHub publishes it for every instance (.github/workflows/release.yml): no instance's setting, ID, domain or route.
    for (const [name, b] of Object.entries(release.worker.env))
      expect({ name, value: b.value ?? "", id: (b as { id?: string }).id }).toEqual({ name, value: "", id: undefined });
    expect(Object.keys(release.worker).filter((k) => /route|domain|account|zone/i.test(k))).toEqual([]);
  });

  test("the Worker's JavaScript, every module counted, stays under 5.6 MB", () => {
    // Not Cloudflare's limit (64 MiB uncompressed on every plan, no compressed limit; a start must take under 1 s):
    // this Worker's own, for its start. On Cloudflare a new copy of the Worker reads every module of the upload before
    // it answers, also one behind an import() that never runs: about 50 ms for each MB (measured 2026-12-08 with
    // Workers of 0 to 5.3 MB). A socket almost always gets a new copy. So more JavaScript is a slower start, wherever
    // it is put: take some out before adding to it. (tests/rules/worker-start.test.ts holds what a start runs.) The
    // templates' files are no part of it (the next test).
    const js = Object.entries(release.modules).filter(([name]) => name.endsWith(".js"));
    const bytes = js.reduce((sum, [, code]) => sum + code.length, 0);
    const largest = js
      .sort(([, a], [, b]) => b.length - a.length)
      .slice(0, 5)
      .map(([name, code]) => `${name} ${(code.length / 1e6).toFixed(2)} MB`);
    expect(bytes, `the largest modules: ${largest.join(", ")}`).toBeLessThan(5_600_000);
  });

  test("the templates' files are static files the server reads, not the Worker's code; each template's guide stays short", () => {
    // A template grows without a cost to the Worker's start: its files (api.js, index.html...) are in templates.json
    // (client/build.ts, server/pages/templates.ts). Its guide (AGENTS.md) is in the code, as every agent's prompt.
    const built = JSON.parse(new TextDecoder().decode(release.assets[TEMPLATE_FILES])) as Record<string, Record<string, string>>;
    // Each template's folder as the repository has it, but template.json and its guide.
    const git = Bun.spawnSync(["git", "ls-files", "templates"], { cwd: new URL("../../..", import.meta.url).pathname });
    const want: Record<string, Record<string, string>> = {};
    for (const path of git.stdout.toString().trim().split("\n")) {
      const [, folder, rel] = path.split(/^templates\/([^/]+)\/(.+)$/);
      if (BUILT.some((t) => t.files == folder) && rel != "template.json" && rel != "AGENTS.md")
        (want[folder] ??= {})[rel] = readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
    }
    expect(built).toEqual(want);
    const code = Object.values(release.modules)
      .map((m) => new TextDecoder().decode(m))
      .join("\n");
    // Every file but the blank page (355 bytes), which a document's new page starts from (worker/objects/document.ts).
    // A line alone may be in the code for another reason (a page's usual head): most of a file's lines may not.
    for (const [folder, files] of Object.entries(built))
      for (const [path, text] of Object.entries(files)) {
        const lines = text.split("\n").filter((l) => l.trim().length > 40);
        if (lines.length > 2 && `${folder}/${path}` != "doc/index.html")
          expect(
            lines.filter((l) => code.includes(l)).length / lines.length,
            `templates/${folder}/${path} is in the Worker's code`
          ).toBeLessThan(0.5);
      }
    for (const [id, guide] of Object.entries(templateGuides()))
      expect(guide.length, `templates' ${id} AGENTS.md: the Worker carries it`).toBeLessThan(3_000);
  });

  test("the quick build (--inline, which `bun erga push` runs) rewrites a stale templates.json, as after a rebase", async () => {
    const out = mkdtempSync(join(tmpdir(), "erga-inline-"));
    try {
      writeFileSync(join(out, "templates.json"), "{}");
      await writeInline(out);
      expect(JSON.parse(readFileSync(join(out, "templates.json"), "utf8"))).toEqual(templateFiles());
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("to workers.dev, with a separate pages zone: every step, and what Cloudflare was asked for", async () => {
    const { result, steps, state } = await run("mock-token", plan());
    expect(steps.filter((s) => s.endsWith(":running")).map((s) => s.split(":")[0])).toEqual(STEPS.map((s) => s.id));
    expect(steps.filter((s) => /:(done|skipped)/.test(s)).length).toBe(STEPS.length);
    expect(result.url).toBe("https://erga.ada-mock.workers.dev");
    expect(result.pages).toBe("*.ada-pages.net");

    const [db] = state.databases;
    expect(db.name).toBe("erga");
    expect(db.migrations).toEqual(Object.keys(release.migrations).sort());
    // Every file, but the headers, which go in the Worker's config.
    expect(Object.keys(state.assets.manifest).sort()).toEqual(
      Object.keys(release.assets)
        .filter((p) => p != HEADERS_FILE)
        .sort()
    );
    expect(new Set(state.assets.uploaded).size).toBe(new Set(Object.values(state.assets.manifest).map((f) => f.hash)).size);

    const worker = state.scripts.erga;
    expect(worker.workersDev).toBe(true);
    expect(worker.modules.sort()).toEqual(Object.keys(release.modules).sort());
    const b = Object.fromEntries(worker.metadata.bindings.map((x: any) => [x.name, x]));
    expect(b.DOCUMENTS).toMatchObject({ type: "durable_object_namespace", class_name: "DocumentObject" });
    expect(b.HOME).toMatchObject({ type: "durable_object_namespace", class_name: "Home" });
    expect(b.DB).toMatchObject({ type: "d1", database_id: db.uuid });
    expect(b.ASSETS.type).toBe("assets");
    expect(b.GITHUB_CLIENT_ID.text).toBe("");
    // Nothing locked: the build's defaults, which an entry's vars may set.
    expect(b.SERVER_CONFIG.text).toBe("");
    expect(b.SESSION_SECRET.type).toBe("secret_text");
    expect(b.GITHUB_CLIENT_SECRET).toBeUndefined();
    expect(b.ANTHROPIC_API_KEY).toBeUndefined();
    expect(b.PAGES_DOMAIN.text).toBe("ada-pages.net");
    expect(b.PAGES_HOST).toBeUndefined();
    // Durable Objects as declarative exports (as cf deploy sends them), never migrations: the build's, all of them.
    expect(worker.metadata.exports).toEqual({
      DocumentObject: { type: "durable-object", storage: "sqlite" },
      OwnStorage: { type: "durable-object", storage: "sqlite" },
      NewsHub: { type: "durable-object", storage: "sqlite" },
      Home: { type: "durable-object", storage: "sqlite" },
      PersonAgent: { type: "durable-object", storage: "sqlite" },
    });
    // No flag names a kind of instance. Every upload keeps the secrets that the Worker has (here: none yet).
    expect(b.DEPLOY_TARGET).toBeUndefined();
    expect(worker.metadata.keep_bindings).toEqual(["secret_text", "secret_key"]);
    expect(worker.metadata.migrations).toBeUndefined();
    expect(worker.tags).toEqual(["erga-deploy"]);
    // The Worker runs first for every path, the hashed files too (server/pages/assets.ts, serveAsset): the homepage's own
    // domain answers its /_erga/ routes (server/app.ts), and a hashed file that isn't there gets a 404 that no browser keeps.
    // (Excluded, /_erga/* went to the static assets alone: a 404 there carried the build's year-long cache header.)
    expect(worker.metadata.assets.config).toEqual({
      html_handling: "none",
      not_found_handling: "none",
      run_worker_first: true,
      _headers: HEADERS,
    });
    expect(worker.metadata.compatibility_flags).toContain("nodejs_compat");

    expect(state.scripts["erga-pages"]).toBeUndefined();
    expect(state.routes.zone0000000000000000000000000002).toEqual([{ pattern: "*.ada-pages.net/*", script: "erga" }]);
  });

  test("to a domain of yours, with documents' pages on a second one", async () => {
    const { result, state } = await run(
      "mock-token",
      plan({
        app: { kind: "domain", zoneId: "zone0000000000000000000000000001", zoneName: "ada-example.com", hostname: "erga.ada-example.com" },
        pages: { kind: "zone", zoneId: "zone0000000000000000000000000002", zoneName: "ada-pages.net" },
        secrets: { SESSION_SECRET: "a-secret-for-the-new-server-0123456789", ANTHROPIC_API_KEY: "sk-ant-mock" },
      })
    );
    expect(result.url).toBe("https://erga.ada-example.com");
    expect(state.domains).toEqual([{ hostname: "erga.ada-example.com", service: "erga", zone_id: "zone0000000000000000000000000001" }]);
    expect(state.dns.zone0000000000000000000000000002).toMatchObject([
      { type: "AAAA", name: "*.ada-pages.net", content: "100::", proxied: true },
    ]);
    expect(state.routes.zone0000000000000000000000000002).toEqual([{ pattern: "*.ada-pages.net/*", script: "erga" }]);
    const b = Object.fromEntries(state.scripts.erga.metadata.bindings.map((x: any) => [x.name, x]));
    expect(b.PAGES_DOMAIN.text).toBe("ada-pages.net");
    expect(b.PAGES_HOST).toBeUndefined();
    expect(b.ANTHROPIC_API_KEY.type).toBe("secret_text");
    expect(state.scripts.erga.workersDev).toBe(false);
    expect(state.scripts["erga-pages"]).toBeUndefined();
  });

  test("again: the same database, nothing to migrate, no Durable Object migration, no files re-sent", async () => {
    const mock = mockCloudflare();
    await run("mock-token", plan(), mock);
    const uploaded = mock.state.assets.uploaded.length;
    const { steps, state } = await run("mock-token", plan(), mock);
    expect(state.databases.length).toBe(1);
    expect(steps.find((s) => s.startsWith("migrations:done"))).toMatch(
      /^migrations:done already up to date; restore point: version [0-9a-f]{8} \(release \w+\), database bookmark \S+$/
    );
    expect(steps.find((s) => s.startsWith("database:done"))).toContain("from before");
    expect(state.scripts.erga.metadata.exports.DocumentObject).toEqual({ type: "durable-object", storage: "sqlite" });
    expect(state.assets.uploaded.length).toBe(uploaded);
  });

  test("makes the workers.dev subdomain when the account has none", async () => {
    const { state, result } = await run("mock-nosub", plan({ subdomain: "ada-new", createSubdomain: true }));
    expect(state.subdomain).toBe("ada-new");
    expect(result.url).toBe("https://erga.ada-new.workers.dev");
  });

  test("refuses to touch a database called erga that isn't Erga's", async () => {
    const mock = mockCloudflare();
    mock.state.databases.push({
      uuid: "11111111-2222-3333-4444-555555555555",
      name: "erga",
      statements: [],
      migrations: [],
      tables: ["notes"],
    });
    await expect(run("mock-token", plan(), mock)).rejects.toThrow(/already has a D1 database called "erga" that isn't Erga's/);
    expect(mock.state.scripts.erga).toBeUndefined();
  });

  test("refuses to overwrite a Worker called erga that isn't Erga", async () => {
    const mock = mockCloudflare();
    mock.state.scripts.erga = { metadata: {}, modules: ["index.js"], workersDev: true, tags: [], namespaces: [] };
    await expect(run("mock-token", plan(), mock)).rejects.toThrow(/already has a Worker called erga that isn't Erga/);
  });

  test("a deploy that stopped part way runs again from the top, and finishes", async () => {
    const mock = mockCloudflare();
    // Stopped after making the database, before its tables (a run whose migration failed): the empty database is reused.
    mock.state.databases.push({ uuid: "11111111-2222-3333-4444-555555555555", name: "erga", statements: [], migrations: [], tables: [] });
    await expect(run("mock-fail-worker", plan(), mock)).rejects.toThrow(
      /Cloudflare had a problem on its side while we tried to upload the Worker \(Cloudflare said: An unknown error has occurred \[code 10013\]\)/
    );
    const { result, state } = await run("mock-token", plan(), mock);
    expect(result.url).toBe("https://erga.ada-mock.workers.dev");
    expect(state.databases.length).toBe(1);
    expect(state.databases[0].migrations).toEqual(Object.keys(release.migrations).sort());
    // And once more, over the finished one: nothing breaks.
    await run("mock-token", plan(), mock);
  });

  test("a failed asset upload is tried again", async () => {
    const { state } = await run("mock-flaky", plan());
    expect(state.scripts.erga).toBeDefined();
  }, 20_000);

  test("assets one by one, when the upload token asks for it", async () => {
    const { state } = await run("mock-token", plan(), mockCloudflare({ singleAssetUploads: true }));
    expect(new Set(state.assets.uploaded).size).toBe(new Set(Object.values(state.assets.manifest).map((f) => f.hash)).size);
    expect(state.calls.some((c) => /\/workers\/assets\/upload\/[0-9a-f]{32}$/.test(c))).toBe(true);
  });

  test("says what went wrong, plainly", async () => {
    await expect(run("not-a-mock-token", plan())).rejects.toThrow(/didn't accept the credential when it tried to read your account/);
    await expect(run("mock-noperm", plan())).rejects.toThrow(
      /isn't allowed to list your D1 databases: the token doesn't have that permission\..*Authentication error \[code 10000\]/
    );
    await expect(run("mock-fail-assets", plan())).rejects.toThrow(
      /Cloudflare had a problem on its side while we tried to start uploading the editor's files \(Cloudflare said: An unknown error has occurred \[code 10013\]\)/
    );
    await expect(run("mock-token", plan({ subdomain: "someone-else" }))).rejects.toThrow(/Your workers.dev subdomain is ada-mock/);
  });
});

describe("around it", () => {
  test("assets are hashed as Cloudflare's direct upload takes them", async () => {
    const h = await assetHash("/a.css", new TextEncoder().encode("body{}"));
    expect(h).toMatch(/^[0-9a-f]{32}$/);
    const expected = new Bun.CryptoHasher("sha256")
      .update(btoa("body{}") + "css")
      .digest("hex")
      .slice(0, 32);
    expect(h).toBe(expected);
  });

  test("per-doc origins parse owner and id from the host under the pages domain", async () => {
    const app = new URL("https://erga.ada.workers.dev/ada/notes?edit");
    const own = fakePlatform({ pagesDomain: () => "erga-pages.dev" });
    expect(pagesOrigin("Ada", "abcd2345", app, own)).toBe("https://abcd2345-ada.erga-pages.dev");
    expect(pagesHost(new URL("https://abcd2345-ada.erga-pages.dev/ada/notes/index.html"), own)).toEqual({ owner: "ada", id: "abcd2345" });
    // Another instance: an origin each on its own pages zone, one level down (its Universal SSL certificate covers it).
    const other = fakePlatform({ pagesDomain: () => "erga-pages-next.test" });
    expect(pagesOrigin("Ada", "abcd2345", new URL("https://next.erga.test/ada/notes"), other)).toBe(
      "https://abcd2345-ada.erga-pages-next.test"
    );
    expect(pagesHost(new URL("https://abcd2345-ada.erga-pages-next.test/ada/notes/"), other)).toEqual({ owner: "ada", id: "abcd2345" });
    expect(pagesHost(new URL("https://abcd2345-ada.erga-pages.test/ada/notes/"), other)).toBeNull();
    expect(pagesHost(new URL("https://abcd2345-ada.next.erga-pages-next.test/ada/notes/"), other)).toBeNull();
  });

  test("DeployError carries Cloudflare's status", () => {
    expect(new DeployError({ message: "x", status: 403 }).status).toBe(403);
  });
});
