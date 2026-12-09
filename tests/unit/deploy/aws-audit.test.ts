// Unit tests for per-deployment SHA-256 audit bundles and deployed-drift checks
// (`deploy/hosts/aws/audit.ts`, `deploy/live/aws.ts`), and the whole audit's judgment and evidence (`posture.ts`).

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, test } from "bun:test";
import {
  auditDir,
  auditProblems,
  compareAuditBundle,
  parseMachineRelease,
  readAuditManifest,
  writeAuditBundle,
  writeEvidence,
} from "../../../deploy/hosts/aws/audit.ts";
import { judge, type Observed, UNREAD } from "../../../deploy/hosts/aws/posture.ts";
import { albIdpSecretName, type AwsShape } from "../../../deploy/hosts/aws/template.ts";
import { checkAwsAuditBundle } from "../../../deploy/live/aws.ts";
import { buildPagesFunctions } from "../../../gate/build.ts";

const domains = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
const oidc = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  userinfo: "https://idp.example.com/userinfo",
  clientId: "cid",
  secretId: albIdpSecretName("erga-test"),
  end: "https://idp.example.com/logout",
};

test("writeAuditBundle writes verbatim GatePages.js, GatePagesSw.js and private nginx conf, removes stale files on change, and formats drift problems", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-audit-unit-"));
  try {
    const { pages: pagesFunction, sw: pagesSwFunction } = await buildPagesFunctions({ shell: domains.app, https: true }, false, () => {});
    const albPrivShape: AwsShape = {
      stack: "erga-test",
      egress: { kind: "nat-instance" },
      domains,
      edge: { kind: "alb", oidc, sessionHours: 168, pagesFunction, pagesSwFunction },
      privateAgent: { host: "mcp.erga.example.com", zone: "Z1", principals: ["111122223333"] },
    };
    const mPriv = writeAuditBundle(dir, albPrivShape, "us-west-2");
    const bDir = auditDir(dir, "erga-test");
    expect(existsSync(join(bDir, "GatePages.js"))).toBe(true);
    expect(existsSync(join(bDir, "GatePagesSw.js"))).toBe(true);
    expect(existsSync(join(bDir, "erga-private-agent.conf"))).toBe(true);
    expect(existsSync(join(bDir, "Firewall.json"))).toBe(true);
    expect(existsSync(join(bDir, "AlbListeners.json"))).toBe(true);
    expect(mPriv.front).toBe("alb");
    expect(mPriv.units.map((u) => u.logicalId)).toEqual(["GatePages", "GatePagesSw", "PrivateAgentNginx", "Firewall", "AlbListeners"]);
    expect(mPriv.units.find((u) => u.logicalId == "PrivateAgentNginx")).toMatchObject({
      file: "erga-private-agent.conf",
      kind: "ec2-file",
      name: "/etc/nginx/erga-private-agent.conf",
      minified: false,
    });
    expect(mPriv.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(readAuditManifest(dir, "erga-test")).toEqual(mPriv);

    // Compare live match vs drift vs missing (including GatePagesSw and EC2 private-agent nginx config).
    const livePriv = Object.fromEntries(mPriv.units.map((u) => [u.logicalId, readFileSync(join(bDir, u.file), "utf8")]));
    expect(compareAuditBundle(bDir, livePriv).ok).toBe(true);
    const driftedPriv = compareAuditBundle(bDir, {
      ...livePriv,
      GatePages: `${livePriv.GatePages}\n// extra`,
      GatePagesSw: `${livePriv.GatePagesSw}\n// extra`,
      PrivateAgentNginx: `${livePriv.PrivateAgentNginx}# stale /oauth/refresh\n`,
    });
    expect(driftedPriv.ok).toBe(false);
    const privLines = auditProblems(driftedPriv);
    expect(privLines.some((l) => l.includes("GatePages") && l.includes("deployed code differs from bundle"))).toBe(true);
    expect(privLines.some((l) => l.includes("GatePagesSw") && l.includes("deployed code differs from bundle"))).toBe(true);
    expect(privLines.some((l) => l.includes("PrivateAgentNginx") && l.includes("deployed code differs from bundle"))).toBe(true);
    const missingPriv = compareAuditBundle(bDir, { GatePages: null, GatePagesSw: null, PrivateAgentNginx: null });
    expect(missingPriv.ok).toBe(false);
    expect(auditProblems(missingPriv).some((l) => l.includes("GatePages") && l.includes("missing on AWS"))).toBe(true);
    expect(auditProblems(missingPriv).some((l) => l.includes("GatePagesSw") && l.includes("missing on AWS"))).toBe(true);
    expect(auditProblems(missingPriv).some((l) => l.includes("PrivateAgentNginx") && l.includes("missing on AWS"))).toBe(true);

    // Rewriting without privateAgent removes stale erga-private-agent.conf and updates bundleHash.
    const plainShape: AwsShape = {
      stack: "erga-test",
      egress: { kind: "nat-instance" },
      domains,
      edge: { kind: "cloudfront", prefixList: "pl-1", pagesFunction, pagesSwFunction },
    };
    const mPlain = writeAuditBundle(dir, plainShape, "us-west-2");
    expect(existsSync(join(bDir, "GatePages.js"))).toBe(true);
    expect(existsSync(join(bDir, "GatePagesSw.js"))).toBe(true);
    expect(existsSync(join(bDir, "Firewall.json"))).toBe(true);
    expect(existsSync(join(bDir, "AlbListeners.json"))).toBe(false);
    expect(existsSync(join(bDir, "erga-private-agent.conf"))).toBe(false);
    expect(mPlain.front).toBe("cloudfront");
    expect(mPlain.units.map((u) => u.logicalId)).toEqual(["GatePages", "GatePagesSw", "Firewall"]);
    expect(mPlain.bundleHash).not.toBe(mPriv.bundleHash);
    expect(readAuditManifest(dir, "erga-test")).toEqual(mPlain);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkAwsAuditBundle skips when absent locally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-audit-absent-"));
  try {
    const res = await checkAwsAuditBundle(
      {
        host: "erga.example.com",
        repo: "github.com/koomen/erga",
        branch: "main",
        aws: {
          account: "111122223333",
          region: "us-west-2",
          stack: "erga-absent",
          bucket: "b",
          machine: "i-1",
          app: "erga.example.com",
          pages: { kind: "domain", domain: "pages.example.net" },
        },
        vars: {},
      },
      dir
    );
    expect(res).toEqual({ problems: [], summary: "audit bundle absent locally" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const entry = {
  host: "erga.example.com",
  repo: "github.com/example/erga",
  branch: "main",
  aws: {
    account: "111122223333",
    region: "us-west-2",
    stack: "erga-test",
    bucket: "erga-bucket",
    machine: "i-0123456789abcdef0",
    app: "erga.example.com",
    pages: { kind: "domain" as const, domain: "pages.example.net" },
  },
  vars: { EXTERNAL_AGENTS: "off", SSO: JSON.stringify({ alb: { signer: "arn:alb" } }) },
};
const nothing: Observed = {
  live: null,
  gateInstalled: null,
  machine: null,
  github: null,
  params: null,
  albArn: null,
  publicIp: null,
  privateHostAddresses: null,
  front: {},
};

test("judge fails closed: a deployment the audit could not read fails every fact, and names each security setting", () => {
  const facts = judge(entry, nothing, [], null);
  expect(facts.filter((f) => f.ok)).toEqual([]);
  for (const id of [
    "code.files",
    "settings.EXTERNAL_AGENTS",
    "settings.agents-off",
    "settings.sso-signer",
    "front.mcp",
    "network.machine-public-address",
  ])
    expect(facts.find((f) => f.id == id)?.observed).toBe(UNREAD);
});

test("parseMachineRelease reads the machine's one line of gzipped JSON", () => {
  const line = gzipSync(
    JSON.stringify({ deployed: "0123456789ab", health: null, files: { "index.js": "a".repeat(64) }, wrangler: "{}" })
  ).toString("base64");
  expect(parseMachineRelease(`${line}\n`)).toEqual({
    deployed: "0123456789ab",
    health: null,
    files: { "index.js": "a".repeat(64) },
    wrangler: "{}",
  });
});

test("writeEvidence: sha256sum -c passes on the folder, and a secret's value is in no file", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-evidence-"));
  try {
    const secret = "s3cr3t-value-never-written";
    const wrangler = JSON.stringify({ vars: { EXTERNAL_AGENTS: "off", GITHUB_CLIENT_SECRET: secret, PRIVATE_AGENT_KEY: secret } });
    const observed: Observed = {
      ...nothing,
      live: "0123456789ab",
      machine: { deployed: "0123456789ab", health: "0123456789ab", files: { "index.js": "b".repeat(64) }, wrangler },
    };
    const run = { facts: judge(entry, observed, [], null), ok: false, observed, liveEdge: { GatePages: "function handler() {}" } };
    const out = join(dir, "evidence");
    writeEvidence(out, entry, run, join(dir, "no-bundle"), new Date("2026-12-09T00:00:00Z"));
    const check = Bun.spawnSync(["shasum", "-a", "256", "-c", "SHA256SUMS"], { cwd: out });
    expect(check.exitCode).toBe(0);
    const all = Bun.spawnSync(["grep", "-rl", secret, out]).stdout.toString();
    expect(all).toBe("");
    expect(JSON.parse(readFileSync(join(out, "settings.json"), "utf8")).vars.GITHUB_CLIENT_SECRET).toBe("(set)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
