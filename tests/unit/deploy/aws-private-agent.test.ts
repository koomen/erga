// Optional AWS PrivateLink agent path (deploy/hosts/aws/machine.ts, deploy/hosts/aws/terraform.ts):
// EC2 nginx listener config, PRIVATE_AGENT_KEY secret loading in deployScript, appOf public shell discovery,
// and atomic nginx sync over SSM.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awsVars } from "../../../deploy/hosts/aws/deployer/aws";
import { deployScript, PRIVATE_AGENT_PORT, privateAgentNginxConf, provisionScript } from "../../../deploy/hosts/aws/machine";
import { PRIVATE_AGENT_LOCATIONS } from "../../../gate/private.ts";
import { deployFacts } from "../../../deploy/hosts/cloudflare/deployer/worker-form";
import { appOf, cloudflareOf } from "../../../server/platform";

test("private agent EC2 listener config allows only agent paths, strips gate and ALB headers, and injects private secret", () => {
  const re = new RegExp(PRIVATE_AGENT_LOCATIONS);
  for (const allowed of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
    "/oauth/register",
    "/oauth/token",
    "/mcp",
    "/mcp/stream",
  ])
    expect(re.test(allowed)).toBe(true);
  for (const refused of [
    "/",
    "/documents",
    "/_edge/sign-in",
    "/oauth/authorize",
    "/oauth/refresh",
    "/tokens/new",
    "/api/health",
    "/admin",
    "/oauth/token/x",
  ])
    expect(re.test(refused)).toBe(false);

  const conf = privateAgentNginxConf("mcp.erga.example.com");
  expect(conf).toContain(`listen 0.0.0.0:${PRIVATE_AGENT_PORT};`);
  expect(conf).toContain("proxy_pass http://127.0.0.1:8080;");
  expect(conf).toContain("proxy_buffering off;");
  expect(conf).toContain("proxy_set_header X-Forwarded-Host mcp.erga.example.com;");
  expect(conf).toContain('proxy_set_header x-erga-gate "";');
  expect(conf).not.toContain("x-erga-caller");
  expect(conf).toContain('proxy_set_header x-amzn-oidc-data "";');
  expect(conf).toContain("include /run/erga-private-agent/secret.conf;");
  expect(conf).toContain('return 404 "Not found";');

  const prov = provisionScript({
    bucket: "erga-bucket",
    region: "us-west-2",
    privateAgent: { host: "mcp.erga.example.com", key: "arn:aws:secretsmanager:us-west-2:1:secret:Priv-1" },
  });
  expect(Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(prov) }).exitCode).toBe(0);
  expect(prov).toContain("erga-private-agent.service");
  expect(prov).toContain("erga-private-agent-secret");
});

test("deployScript loads PRIVATE_AGENT_KEY when configured and fails closed if unreadable", () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-priv-deploy-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  tool(
    "aws",
    `case "$1 $2" in
  "s3 cp") cat "$FAKE/release.tgz" > "$4" ;;
  "s3 ls") echo node ;;
  "ssm get-parameters-by-path") echo '{"Parameters":[{"Name":"/erga/erga/SESSION_SECRET","Value":"session-secret"}]}' ;;
  "secretsmanager get-secret-value")
    case "$4" in
      "$FAKE_PRIV") echo the-private-key ;;
      *) echo "AccessDenied" >&2; exit 254 ;;
    esac ;;
esac`
  );
  tool("celld", `[ "$1" = deploy ] && cp wrangler.json "$FAKE/loaded.json"; true`);
  tool(
    "curl",
    `python3 -c 'import json, os
upload = json.load(open(os.environ["FAKE"] + "/loaded.json"))["vars"]["ERGA_UPLOAD"]
print(json.dumps({"ok": True, "version": "v1", "upload": upload, "checks": {}}))'`
  );
  tool(
    "sed",
    `if [ "$1" = -i ] && [ "$(uname)" = Darwin ]; then shift; exec ${Bun.which("sed")} -i '' "$@"; fi; exec ${Bun.which("sed")} "$@"`
  );
  const PRIV = "arn:aws:secretsmanager:us-west-2:1:secret:Priv-1";
  const run = (privateAgentKey: string) => {
    const release = join(dir, "release");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "wrangler.json"), JSON.stringify({ vars: { PRIVATE_AGENT_HOST: "mcp.erga.example.com" } }));
    Bun.spawnSync(["tar", "-czf", join(dir, "release.tgz"), "-C", release, "."]);
    rmSync(join(dir, "loaded.json"), { force: true });
    const script = deployScript({
      bucket: "bucket",
      region: "us-west-2",
      stack: "erga",
      version: "v1",
      privateAgentKey,
    }).replaceAll("/var/lib/erga", join(dir, "state"));
    return Bun.spawnSync(["bash", "-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: dir, FAKE_PRIV: PRIV },
    });
  };
  try {
    const ok = run(PRIV);
    expect([ok.exitCode, ok.stderr.toString()]).toEqual([0, ""]);
    const vars = JSON.parse(readFileSync(join(dir, "loaded.json"), "utf8")).vars;
    expect(vars).toMatchObject({
      PRIVATE_AGENT_KEY: "the-private-key",
      SESSION_SECRET: "session-secret",
      PRIVATE_AGENT_HOST: "mcp.erga.example.com",
    });
    const bad = run("arn:bad");
    expect([bad.exitCode == 0, existsSync(join(dir, "loaded.json"))]).toEqual([false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appOf reads AWS deploy.app from awsVars ERGA_DEPLOY so private listener advertises the public shell; cloudflareOf is true for a Cloudflare deploy's facts only", () => {
  const vars = awsVars(
    {
      kind: "aws",
      account: "432663247467",
      region: "us-west-2",
      stack: "erga",
      bucket: "bucket",
      machine: "i-123",
      app: "Erga.Example.COM",
      pages: { kind: "domain", domain: "pages.example.net" },
      privateAgent: { host: "mcp.erga.example.com", key: "arn:aws:secretsmanager:us-west-2:1:secret:Priv", service: "svc" },
    },
    {},
    "v1"
  );
  expect(appOf(JSON.parse(vars.ERGA_DEPLOY))).toBe("erga.example.com");
  expect(appOf({ app: { kind: "domain", hostname: "Docs.Example.org" } })).toBe("docs.example.org");
  expect(appOf({ app: { kind: "domain", hostname: "" } })).toBeNull();
  expect(appOf({ app: { kind: "workers.dev" }, worker: "erga", subdomain: "team" })).toBe("erga.team.workers.dev");
  expect(appOf({ aws: { app: "" } })).toBeNull();
  expect(appOf(null)).toBeNull();
  // Only a Cloudflare deploy's facts say that Cloudflare is the server's front (its header names the caller there
  // only: shared/http.ts): AWS's facts, a caller's guess and none at all don't.
  const cloudflare = deployFacts(
    {
      kind: "cloudflare",
      account: "a".repeat(32),
      worker: "erga",
      database: "d",
      app: { kind: "domain", hostname: "erga.example.com" },
      pages: { kind: "domain", domain: "pages.example.net" },
    } as never,
    {}
  );
  expect([cloudflare, JSON.parse(vars.ERGA_DEPLOY), { account: 1 }, { aws: {} }, {}, "account", null].map(cloudflareOf)).toEqual([
    true,
    false,
    false,
    false,
    false,
    false,
    false,
  ]);
});
