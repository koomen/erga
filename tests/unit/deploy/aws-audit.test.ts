// Unit tests for unminified AWS edge builds (`cleanUnminified`), per-deployment SHA-256 audit bundles,
// ZIP extraction edge cases, and deployed-drift checks (`deploy/hosts/aws/audit.ts`, `deploy/live/aws.ts`).

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  auditDir,
  auditProblems,
  compareAuditBundle,
  extractZipFile,
  readAuditManifest,
  writeAuditBundle,
} from "../../../deploy/hosts/aws/audit.ts";
import { gateCode } from "../../../deploy/hosts/aws/gate.ts";
import type { AwsShape } from "../../../deploy/hosts/aws/template.ts";
import { checkAwsAuditBundle } from "../../../deploy/live/aws.ts";
import { cleanUnminified, isMinified } from "../../../gate/build.ts";

const domains = { app: "erga.example.com", appZone: "Z1", pages: "pages.example.net", pagesZone: "Z2" };
const oidc = {
  issuer: "https://idp.example.com",
  authorize: "https://idp.example.com/auth",
  token: "https://idp.example.com/token",
  clientId: "cid",
  end: "https://idp.example.com/logout",
};

test("cleanUnminified strips dead boolean branches and bundler comments while keeping valid JS", () => {
  const src = `// gate/foo.ts\nfunction f(x) {\n  if (false) { dead(); }\n  if (false) { a(); } else { b(); }\n  if (true) { c(); } else { d(); }\n  if (x) { ok(); } else if (false) { no(); }\n  if (x) { ok2(); } else {}\n}\n`;
  const out = cleanUnminified(src);
  expect(out).not.toContain("// gate/foo.ts");
  expect(out).not.toContain("dead()");
  expect(out).not.toContain("a()");
  expect(out).not.toContain("d()");
  expect(out).not.toContain("no()");
  expect(out).toContain("b()");
  expect(out).toContain("c()");
  expect(out).toContain("ok()");
  expect(out).toContain("ok2()");
});

test("writeAuditBundle writes verbatim unminified off+privateHost edge files, removes stale files on mode change, and formats drift problems", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-audit-unit-"));
  try {
    const oauthShape: AwsShape = {
      stack: "erga-test",
      egress: { kind: "nat-instance" },
      domains,
      edge: { kind: "gate", prefixList: "pl-1", code: await gateCode("erga-test", domains, oidc, "us-west-2", 14, "oauth") },
    };
    const mOauth = writeAuditBundle(dir, oauthShape, "us-west-2");
    const bDir = auditDir(dir, "erga-test");
    expect(existsSync(join(bDir, "GateAgents.js"))).toBe(true);
    expect(existsSync(join(bDir, "GateOauthLambda.js"))).toBe(true);
    expect(mOauth.units.map((u) => u.logicalId)).toContain("GateAgents");

    // Rewriting for agents=off + privateHost removes stale GateAgents.js / GateOauthLambda.js and adds nginx conf.
    const offShape: AwsShape = {
      stack: "erga-test",
      egress: { kind: "nat-instance" },
      domains,
      edge: {
        kind: "gate",
        prefixList: "pl-1",
        code: await gateCode("erga-test", domains, oidc, "us-west-2", 14, "off", {
          privateHost: "mcp.erga.example.com",
          redirects: ["https://service.example.org/cb"],
          trustedRedirects: ["https://service.example.org/cb"],
        }),
      },
      privateAgent: { host: "mcp.erga.example.com", zone: "Z1", principals: ["111122223333"] },
    };
    const mOff = writeAuditBundle(dir, offShape, "us-west-2");
    expect(existsSync(join(bDir, "GateAgents.js"))).toBe(false);
    expect(existsSync(join(bDir, "GateOauthLambda.js"))).toBe(false);
    expect(existsSync(join(bDir, "erga-private-agent.conf"))).toBe(true);
    expect(mOff.units.find((u) => u.logicalId == "PrivateAgentNginx")).toMatchObject({
      file: "erga-private-agent.conf",
      kind: "ec2-file",
      name: "/etc/nginx/erga-private-agent.conf",
      minified: false,
    });
    expect(mOff.bundleHash).not.toBe(mOauth.bundleHash);
    expect(mOff.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(readAuditManifest(dir, "erga-test")).toEqual(mOff);
    for (const id of ["GateEdge", "GateRequest", "GateResponse", "GateLambda"]) {
      const u = mOff.units.find((x) => x.logicalId == id)!;
      expect(u.minified).toBe(false);
      expect(isMinified(readFileSync(join(bDir, u.file), "utf8"))).toBe(false);
    }

    // Compare live match vs drift vs missing (including EC2 private-agent nginx config).
    const live = Object.fromEntries(mOff.units.map((u) => [u.logicalId, readFileSync(join(bDir, u.file), "utf8")]));
    expect(compareAuditBundle(bDir, live).ok).toBe(true);
    const drifted = compareAuditBundle(bDir, {
      ...live,
      GateRequest: `${live.GateRequest}\n// extra`,
      GateLambda: null,
      PrivateAgentNginx: `${live.PrivateAgentNginx}# stale /oauth/refresh\n`,
    });
    expect(drifted.ok).toBe(false);
    const lines = auditProblems(drifted);
    expect(lines.some((l) => l.includes("GateRequest") && l.includes("deployed code differs from bundle"))).toBe(true);
    expect(lines.some((l) => l.includes("GateLambda") && l.includes("missing on AWS"))).toBe(true);
    expect(lines.some((l) => l.includes("PrivateAgentNginx") && l.includes("deployed code differs from bundle"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractZipFile returns null on malformed or missing entries and checkAwsAuditBundle skips when absent locally", async () => {
  expect(extractZipFile(new Uint8Array([1, 2, 3]), "index.js")).toBeNull();
  expect(extractZipFile(new Uint8Array(64), "index.js")).toBeNull();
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
