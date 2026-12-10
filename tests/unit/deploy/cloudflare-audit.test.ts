import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256, UNREAD } from "../../../deploy/audit.ts";
import type { CloudflareEntry } from "../../../deploy/cli/config.ts";
import { writeCloudflareEvidence } from "../../../deploy/hosts/cloudflare/audit.ts";
import type { CloudflareSpec } from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import { judge, type Observed, refusedFiles, servedAs, signInOrigins } from "../../../deploy/hosts/cloudflare/posture.ts";

const enc = new TextEncoder();
const spec: CloudflareSpec = {
  settings: { EXTERNAL_AGENTS: "off", SERVER_DEFAULTS: "{}" },
  target: {
    kind: "cloudflare",
    account: "acc1",
    worker: "erga-example",
    database: "erga-example",
    app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
    pages: { kind: "zone", zoneName: "pages.example.net" },
  },
};
const nothing: Observed = {
  deployment: null,
  version: null,
  modules: null,
  github: null,
  databaseId: null,
  deployer: null,
  health: null,
  files: {},
  front: {},
};

test("servedAs: a page may gain only what the server puts before its </body>", () => {
  const page = enc.encode("<html><head></head><body><main></main></body></html>");
  const as = (got: string, status = 200) => servedAs("/_erga/a.html", page, sha256(page), { status, bytes: enc.encode(got) });
  expect(as("<html><head></head><body><main></main></body></html>")).toBe("same");
  expect(as("<html><head></head><body><main></main><div>corner</div></body></html>")).toBe("same");
  expect(as("<html><head><script src=//evil.example.com></script></head><body><main></main></body></html>")).toBe("differs");
  expect(as("<html><head></head><body><main>x</main><div>corner</div></body></html>")).toBe("differs");
  expect(as("", 404)).toBe("not served");
  expect(as("", 401)).toBeNull();
  expect(servedAs("/a.js", enc.encode("a()"), sha256("a()"), { status: 200, bytes: enc.encode("a();evil()") })).toBe("differs");
});

test("judge fails closed: an instance the audit could not read fails every fact, and names each setting of the entry", () => {
  const facts = judge(spec, nothing);
  expect(facts.filter((f) => f.ok)).toEqual([]);
  const ids = facts.map((f) => f.id);
  for (const id of [
    "code.deployment",
    "code.modules",
    "code.static-files",
    "settings.EXTERNAL_AGENTS",
    "settings.ERGA_DEPLOY",
    "front.mcp",
  ])
    expect(ids).toContain(id);
  expect(facts.find((f) => f.id == "front.mcp")?.observed).toBe(UNREAD);
});

test("writeCloudflareEvidence: sha256sum -c passes on the folder, and a secret's value is in no file", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-cf-evidence-"));
  try {
    const secret = "s3cr3t-value-never-written";
    const observed: Observed = {
      ...nothing,
      version: {
        id: "v1",
        bindings: [
          { name: "ERGA_VERSION", type: "plain_text", text: "0123456789ab" },
          { name: "GITHUB_CLIENT_SECRET", type: "plain_text", text: secret },
          { name: "SESSION_SECRET", type: "secret_text" },
        ],
        runtime: {},
      },
      modules: { "index.js": "b".repeat(64) },
      files: { "/a.js": { status: 200, bytes: enc.encode("a()") }, "/b.js": null },
    };
    const run = { facts: judge(spec, observed), ok: false, observed };
    const entry = { host: "erga.example.com", worker: "erga-example" } as CloudflareEntry;
    const out = join(dir, "evidence");
    writeCloudflareEvidence(out, entry, run, new Date("2026-12-09T00:00:00Z"));
    expect(Bun.spawnSync(["shasum", "-a", "256", "-c", "SHA256SUMS"], { cwd: out }).exitCode).toBe(0);
    expect(Bun.spawnSync(["grep", "-rl", secret, out]).stdout.toString()).toBe("");
    const settings = JSON.parse(readFileSync(join(out, "settings.json"), "utf8")) as { name: string; text?: string }[];
    expect(settings.find((b) => b.name == "GITHUB_CLIENT_SECRET")?.text).toBe("(set)");
    expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).commit).toBe("0123456789ab");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refusedFiles: members only passes when a stranger is refused each file: 401, 403, or a redirect to sign in", () => {
  const to = signInOrigins({
    settings: { SSO: '{"oidc":{"issuer":"https://id.example.com","authorize":"https://id.example.com/auth","client":"c"}}' },
  } as unknown as CloudflareSpec);
  const s = (status: number, location: string | null = null) => ({ status, bytes: new Uint8Array(), location });
  const check = (got: [string, ReturnType<typeof s> | null][] | null) => refusedFiles("erga.example.com", to, got);
  expect(
    check([
      ["/a.js", s(401)],
      ["/b.js", s(403)],
      ["/c.js", s(302, "/_edge/sign-in?next=/c.js")],
      ["/d.js", s(302, "https://erga.example.com/auth/sign-in")],
      ["/e.js", s(302, "https://id.example.com/auth?client_id=c")],
    ]).ok
  ).toBe(true);
  for (const bad of [
    s(200),
    s(404),
    s(302, "/b.js"),
    s(302, "/a.js"),
    s(302),
    s(301, "https://cdn.example.net/a.js"),
    s(302, "http://erga.example.com/_edge/sign-in"),
  ])
    expect(check([["/a.js", bad]])).toMatchObject({ ok: false, observed: "0 refused, 1 not refused, 0 unread" });
  expect(
    check([
      ["/a.js", s(401)],
      ["/b.js", null],
    ])
  ).toMatchObject({ ok: false, observed: "1 refused, 0 not refused, 1 unread" });
  expect(check([["/a.js", null]])).toMatchObject({ ok: false, observed: UNREAD });
  expect(check(null)).toMatchObject({ ok: false, expected: UNREAD });
  const access = signInOrigins({ settings: { SSO: '{"access":{"team":"acme","aud":"x"}}' } } as unknown as CloudflareSpec);
  expect(access.idp).toBe("https://acme.cloudflareaccess.com");
});
